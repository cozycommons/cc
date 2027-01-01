import React, {useEffect} from 'react';
import {ChevronRight, LayoutGrid} from 'lucide-react';
import {ArcadeLink as Link} from './PackagePreview.jsx';
import ArcadeSubNav from './ArcadeSubNav';
import {HomeCard} from './ArcadeHome';
import {gameLink, seriesCards} from './games';

export default function SeriesPage({series, games}) {
  useEffect(() => {window.scrollTo(0, 0);}, [series.id]);
  return <div className="arcade-portal">
    <ArcadeSubNav active="all" />
    <nav className="portal-crumb" aria-label="Breadcrumb">
      <LayoutGrid size={15} /><Link to="/arcade">All games</Link>
      <ChevronRight size={14} /><Link to={gameLink(series.id)} aria-current="page">{series.title}</Link>
    </nav>
    <div className="home">
      <section aria-labelledby="series-title">
        <h2 id="series-title">Which {series.title}?</h2>
        <p className="home-note">Pick one to start playing.</p>
        <ul className="home-grid home-grid--series">
          {seriesCards(series, games).map(card => <HomeCard key={card.id} card={card} priority />)}
        </ul>
      </section>
    </div>
  </div>;
}
