"""Explicit, training-only MoM addendum to a frozen E1/E2 fit. No held-out read."""
import hashlib
import json
import math
from pathlib import Path
import statistics
from datetime import datetime, timezone

from . import season_backtest as historical
from .season_coverage import outside_git


def compute(fitted, training, prior_data):
    if training['season'] != 2025 or prior_data['season'] != 2024:
        raise ValueError('Strength split accepts 2025 training and 2024 prior only')
    if not historical.usable(training) or not historical.usable(prior_data):
        raise ValueError('Insufficient frozen training inputs')
    selected = fitted['form']['ROS']
    noise = fitted['noise']
    if not selected or not noise:
        raise ValueError('Insufficient frozen ROS form or E2 noise')
    prior = historical.prior_means(prior_data)
    errors, noise_shares = [], []
    for cutoff in historical.cutoffs(training):
        rows, _ = historical.horizon_rows(training, prior, cutoff, 'ROS', selected['window_days'])
        for row in rows:
            mean = historical.estimate(row['feature'], selected['k'])
            errors.append(mean-row['actual'])
            noise_shares.append((noise['sd_scale']*max(1., abs(mean))**noise['sd_power'])**2/row['games'])
    if len(errors) < 2:
        raise ValueError('Insufficient ROS mean errors')
    residual_variance = statistics.variance(errors)
    noise_variance = statistics.mean(noise_shares)
    return {'status': 'pass', 'strength_variance': max(0., residual_variance-noise_variance),
            'ros_error_variance': residual_variance, 'mean_game_noise_share': noise_variance,
            'n_player_cutoffs': len(errors),
            'label': 'Assumption: training ROS method-of-moments residual split; not identified latent player strength.',
            'limitations': 'Frozen E1/E2, in-sample training residuals and overlapping ROS horizons; sigma_game_squared/n approximation omits within-week covariance. No held-out evaluation or accuracy claim.'}


def create_addendum(fit_path, output):
    """No refit: verify and reuse frozen 2024/2025 inputs, E1 weights and E2."""
    fit_path, output = Path(fit_path), Path(output)
    outside_git(output)
    raw = fit_path.read_bytes()
    fitted = json.loads(raw)
    if fitted.get('source_sha256') != historical.source_metadata()['source_sha256']:
        raise ValueError('Frozen historical implementation differs')
    by_year = {}
    for source in fitted['sources']:
        # Guard before opening any source; never inspect a held-out artifact.
        name = Path(source['path']).name
        year = next((year for year in (2024, 2025) if name == f'espn-{year}-player-response.json'), None)
        if year is None or year in by_year:
            raise ValueError('Only frozen 2024 and 2025 source paths are permitted')
        path = Path(source['path'])
        coverage = source.get('coverage_sources', [])
        directories = {Path(s['path']).parent for s in coverage}
        if len(directories) > 1:
            raise ValueError('Mixed coverage directories')
        kwargs = {'calendar_dir': path.parent, 'allow_calendar_fetch': False}
        if directories:
            kwargs['coverage_summaries'] = directories.pop()
        data = historical.load_season(path, year, fitted['scoring'], **kwargs)
        # Empty coverage metadata is immaterial; every actual coverage source
        # and raw input must agree exactly with the frozen fit.
        actual = dict(data['source'])
        actual.setdefault('coverage_sources', [])
        expected = dict(source)
        expected.setdefault('coverage_sources', [])
        if actual != expected:
            raise ValueError('Frozen source hashes/provenance differ')
        by_year[year] = data
    if set(by_year) != {2024, 2025}:
        raise ValueError('Both frozen training sources are required')
    result = compute(fitted, by_year[2025], by_year[2024])
    result.update(frozen_fit_path=str(fit_path), frozen_fit_sha256=hashlib.sha256(raw).hexdigest(),
                  spec_hash=fitted['spec_hash'], sources=fitted['sources'],
                  created_at=datetime.now(timezone.utc).isoformat(),
                  implementation_sha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                  heldout_opened=False, heldout_evaluation=False, E1_E2_refitted=False)
    historical.private_write(output, result)
    return {'output': str(output), 'status': result['status']}
