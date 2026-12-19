import React from 'react';
import ProjectLink from './ProjectLink.jsx';
import { APPS_DIRECTORY_URL, PROJECT_SHELVES } from './projectCatalog.js';

export default function ProjectsMenuPanel({ onNavigate }) {
  return (
    <>
      {PROJECT_SHELVES.map((shelf) => (
        <div key={shelf.name} role="group" aria-label={shelf.name}>
          <strong aria-hidden="true">{shelf.name}</strong>
          {shelf.projects.map(({ name, href, Icon }) => (
            <ProjectLink key={href} href={href} onClick={onNavigate}><Icon />{name}</ProjectLink>
          ))}
        </div>
      ))}
      <a className="cc-projects-directory" href={APPS_DIRECTORY_URL}>Cozy Apps directory</a>
    </>
  );
}
