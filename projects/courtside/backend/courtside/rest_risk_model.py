"""Pure sufficient-statistic fits for the display-only multi-season rest shadow."""
from collections import defaultdict
import math
import re
import unicodedata

from .forecast_model import ACTIVE_PLAY


def name_key(name):
    if ',' in name:
        last, first = name.split(',', 1)
        name = first+' '+last
    return re.sub('[^a-z0-9]', '', unicodedata.normalize('NFKD', name).encode('ascii', 'ignore').decode().lower())


def odds(p, effect):
    p = min(.999, max(.001, p))
    return 1/(1+math.exp(-(math.log(p/(1-p))+effect)))


class Model:
    """8 weighted pseudo-games for own history; pooled cells get 20. No season slope."""
    def __init__(self, rows, target_season):
        self.counts = defaultdict(lambda: [0., 0., 0, 0])
        self.rows = rows
        for r in rows:
            w = .8 ** abs(target_season-r['season'])
            for key in self.keys(r):
                c = self.counts[key]
                c[0] += w
                c[1] += w*(1-r['played'])
                c[2] += 1
                c[3] += 1-r['played']
        self.effects = {}
        # Fit offsets on top of the night/age/role/own baseline, not raw pooled risks.
        for label in [('month', m) for m in range(1,13)]+[('status', t) for t in ('Rest','returned_7d','DAY_TO_DAY')]:
            sample = [r for r in rows if (int(r['day'][5:7]) == label[1] if label[0]=='month' else label[1] in r['terms'])]
            if len(sample) < 10:
                self.effects[label] = (0., len(sample))
                continue
            values = []
            for r in sample:
                p = self.base(r)[0]
                for prior_label, (effect, n) in self.effects.items():
                    if prior_label[0]=='month' and int(r['day'][5:7])==prior_label[1] or prior_label[0]=='status' and prior_label[1] in r['terms']:
                        p = odds(p, effect)
                values.append((p, 1-r['played'], .8**abs(target_season-r['season'])))
            lo, hi = -4., 4.
            for _ in range(28):
                mid = (lo+hi)/2
                # Ridge shrink toward no offset, equivalent to 20 neutral pseudo-games.
                gradient = sum(w*(y-odds(p, mid)) for p,y,w in values)-5*mid
                if gradient > 0:
                    lo = mid
                else:
                    hi = mid
            self.effects[label] = ((lo+hi)/2, len(sample))

    @staticmethod
    def keys(r):
        cell = tuple(r['cell'])
        night = r.get('night','second')
        return [('league',night), ('cell',night,cell), ('own',night,r['pid'])]

    def base(self, r):
        league, cell, own = (self.counts[k] for k in self.keys(r))
        lp = league[1]/league[0] if league[0] else 1-ACTIVE_PLAY
        cp = (cell[1]+20*lp)/(cell[0]+20)
        return (own[1]+8*cp)/(own[0]+8), cp, own

    def predict(self, r):
        p, cp, own = self.base(r)
        baseline = {**r, 'night':'other'}
        bp = self.base(baseline)[0]
        terms = [dict(term='age × role',cell=list(r['cell']),p_sit=cp),
                 dict(term='own '+r.get('night','second')+' nights',n=own[2],sat=own[3],weighted_n=own[0],pseudo_games=8,p_sit=p)]
        omitted = [f'{t}: no saved feed coverage' for t in r.get('missing_history',[])]
        for label in [('month',int(r['day'][5:7]))]+[('status',t) for t in r['terms']]:
            effect,n = self.effects[label]
            if n < 10:
                omitted.append(f'{label[1]}: {n}/10 games; omitted')
            else:
                p = odds(p,effect)
                bp = odds(bp,effect)
                terms.append(dict(term=str(label[1]),n=n,log_odds=effect))
        reason = f"sat {own[3]} of {own[2]} {r.get('night','second')} nights since 2022"
        if r['terms']:
            reason += '; '+', '.join({'Rest':'rest/management listed in last 14 days','returned_7d':'recent return','DAY_TO_DAY':'questionable/day-to-day'}.get(t,t) for t in r['terms'])
        return dict(p_sit=p,baseline_p_sit=bp,terms=terms,omitted=omitted,reason=reason)
