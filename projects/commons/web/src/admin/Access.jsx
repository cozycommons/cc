import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import { Row } from './AdminControls.jsx';
import Apps from './Apps.jsx';
import FactoryAdmin from './FactoryAdmin.jsx';
import ProjectAccess from './ProjectAccess.jsx';
import TestAccounts from './TestAccounts.jsx';
import Users from './Users.jsx';

export default function Access({ page, project, linkTo, onAccessLost, onRecheck }) {
  const home = page === 'home';
  const [visited, setVisited] = useState(home);
  if (home && !visited) setVisited(true);
  const appLink = (slug) => linkTo('projects', slug);
  const app = project && project !== 'chat';

  return <>
    {!home && <Link className="admin-back-link" to={linkTo('access')}><ChevronLeft size={18} aria-hidden="true" />Access</Link>}
    {visited && <div className="admin-access" hidden={!home}>
      <Users onAccessLost={onRecheck} onRoleChanged={onRecheck} />
      <div className="admin-access-side">
        <Apps linkTo={appLink} onAccessLost={onRecheck} first={<Row name="Cozy Chat" details="Invite only" to={appLink('chat')} />} />
        <section className="admin-panel" aria-label="Agents">
          <h2>Agents</h2>
          <ul className="admin-list">
            <Row name="Test accounts" details="Let agents try your apps" to={linkTo('testers')} />
            <Row name="Factory" details="Admin access for agents" to={linkTo('factory')} />
          </ul>
        </section>
      </div>
    </div>}
    {!home && <div className="admin-detail">
      {app && <Apps key={project} project={project} linkTo={appLink} onAccessLost={onRecheck} />}
      {project === 'chat' && <ProjectAccess project="chat" title="Cozy Chat" onAccessLost={onRecheck} />}
      {page === 'testers' && <TestAccounts onAccessLost={onAccessLost} />}
      {page === 'factory' && <FactoryAdmin onAccessLost={onAccessLost} />}
    </div>}
  </>;
}
