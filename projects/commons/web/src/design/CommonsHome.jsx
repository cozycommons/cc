import React from 'react';
import './commons-theme.css';
import './cozy-home.css';
import SiteHeader from '../components/SiteHeader.jsx';
import ProjectLink from '../projects/ProjectLink.jsx';
import { PROJECT_SHELVES } from '../projects/projectCatalog.js';

export default function CommonsHome() {
  React.useEffect(() => {
    document.body.classList.add('commons-theme', 'commons-home-body');
    return () => document.body.classList.remove('commons-theme', 'commons-home-body');
  }, []);

  return (
    <div className="commons-home">
      <SiteHeader />
      <main>
        <h1 className="sr-only">Cozy Commons</h1>
        {PROJECT_SHELVES.map((shelf) => (
          <section key={shelf.name} className="cc-home-shelf" aria-label={shelf.name}>
            <h2>{shelf.name}</h2>
            <div className="cc-home-shelf__projects">
              {shelf.projects.map(({ name, href, summary, Icon }) => (
                <ProjectLink key={href} className="cc-home-project" href={href} aria-label={`Open ${name}: ${summary}`}>
                  <span className="cc-home-project__icon" aria-hidden="true"><Icon /></span>
                  <span className="cc-home-project__name">{name}</span>
                  <span className="cc-home-project__summary">{summary}</span>
                </ProjectLink>
              ))}
            </div>
          </section>
        ))}
      </main>
    </div>
  );
}
