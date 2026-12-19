import React from 'react';
import '@cozy/design-system/cozy-wabi/components.css';
import './cozy-home.css';
import { ArrowRight } from 'lucide-react';
import SiteHeader from '../components/SiteHeader.jsx';
import ProjectLink from '../projects/ProjectLink.jsx';
import { APPS_DIRECTORY_URL, PROJECT_SHELVES } from '../projects/projectCatalog.js';

export default function CozyWabiLanding() {
  React.useEffect(() => {
    document.body.classList.add('commons-home-body');
    return () => document.body.classList.remove('commons-home-body');
  }, []);

  return (
    <div className="cc-page commons-home">
      <SiteHeader />
      <main>
        <h1>Little apps for friends</h1>
        <p className="cc-home-lead">Games, plans and kitchen maths. Pick something off the shelf.</p>
        {PROJECT_SHELVES.map((shelf) => (
          <section key={shelf.name} className="cc-home-shelf" aria-label={shelf.name}>
            <h2>{shelf.name}</h2>
            <div className="cc-home-shelf__projects">
              {shelf.projects.map(({ name, href, summary, Icon }) => (
                <div key={href} className="cc-home-shelf__slot">
                  <ProjectLink className="cc-home-project" href={href} aria-label={`Open ${name}: ${summary}`}>
                    <span className="cc-home-project__arrow" aria-hidden="true"><ArrowRight size={16} /></span>
                    <span className="cc-home-project__icon" aria-hidden="true"><Icon /></span>
                    <span className="cc-home-project__name">{name}</span>
                    <span className="cc-home-project__summary">{summary}</span>
                  </ProjectLink>
                </div>
              ))}
            </div>
          </section>
        ))}
        <p className="cc-home-directory"><a href={APPS_DIRECTORY_URL}>Open Cozy Apps directory</a></p>
      </main>
    </div>
  );
}
