"""Contracts of the offline experiment, not a runtime promotion gate."""
from pathlib import Path
import sys
import pytest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
import games_missed_v3_study as study


def row(year,played=60,spells=(10,12),**kw):
    return dict(pid=1,name='Example',season=year,played=played,games=82,
                minutes=30,age=28,spells=list(spells),**kw)


def test_catastrophe_needs_prior_rotation_and_a_dominant_half_season_span():
    lost=row(2024,0,(82,),rotation_carry=True)
    assert study.annotate([lost])[0]['shape']=='other'
    assert study.annotate([row(2023),lost])[-1]['shape']=='catastrophic'
    assert study.shape(row(2024,20,(41,21)),row(2023))=='other'
    assert study.shape(row(2024,60,(2,4,16)),row(2023))=='recurrent'
    assert study.shape(lost,row(2023)|{'minutes':10})=='other'


def test_future_seasons_do_not_establish_past_catastrophe():
    lost=row(2023,0,(82,))
    assert study.annotate([lost,row(2024)])[0]['shape']=='other'


def test_plain_candidate_preserves_v21_without_shape_adjustments():
    rows=study.annotate([row(2022),row(2023)])
    base=study.gm.estimate(rows,1,2025)['share']
    assert study.candidate(rows,1,2025,'recurrent',.15)==pytest.approx(base)
    assert study.candidate(rows,1,2025,'catastrophe',.15)==pytest.approx(base)


def test_repeat_long_absence_is_scored_even_after_loss_of_rotation_role():
    rows=study.annotate([row(2022),row(2023,0,(82,),rotation_carry=True),row(2024,1,(81,))])
    # A matched control is explicit, not synthesized when the outcome is missing.
    rows += study.annotate([dict(row(y),pid=2) for y in (2022,2023,2024)])
    result=study.followup(rows)['1:all']
    assert result['share']['n']==1
    assert result['share']['mean']==pytest.approx(1/82)
    assert result['long']['mean']==1
